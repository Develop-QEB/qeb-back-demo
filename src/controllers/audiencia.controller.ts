import { Request, Response } from 'express';
import prisma from '../utils/prisma';
import { AuthRequest } from '../types';
import {
  audienciaDashboard, cargarAudienciaExcel, calcularAudiencia, calcularAudienciaRegistro, getConfigAudiencia, mostrarAudienciaPropuesta,
  setMostrarAudienciaPropuesta, EntradaCara, TipoRegistro, PeriodoBase, TratamientoUbicacion,
} from '../services/audiencia.service';
import { getConfigPorToken } from '../services/disponibilidad.service';
import { dashboardController, parseInventoryDetailParams } from './dashboard.controller';
import { cache, CACHE_TTL } from '../utils/cache';

const MAX_CARAS = 5000;
const TIPOS: TipoRegistro[] = ['solicitud', 'propuesta', 'campania'];
const PERIODOS: PeriodoBase[] = ['mensual', 'catorcenal', 'semanal', 'diario'];
const TRATAMIENTOS: TratamientoUbicacion[] = ['ubicacion', 'dividir', 'cara'];

const err = (res: Response, code: number, error: string) => { res.status(code).json({ success: false, error }); };

function leerCaras(raw: unknown): EntradaCara[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_CARAS) return null;
  return raw.map((c: Record<string, unknown>) => ({
    inventario_id: Number(c?.inventario_id),
    inicio: (c?.inicio as string) ?? null,
    fin: (c?.fin as string) ?? null,
    spots: c?.spots != null ? Number(c.spots) : null,
    hora_inicio: (c?.hora_inicio as string) ?? null,
    hora_fin: (c?.hora_fin as string) ?? null,
    circuito_id: c?.circuito_id != null ? Number(c.circuito_id) : null,
    circuito: (c?.circuito as string) ?? null,
  }));
}

const multi = (raw: unknown): string[] =>
  (Array.isArray(raw) ? raw : raw != null ? String(raw).split(',') : []).map((v) => String(v).trim()).filter(Boolean);

export const audienciaController = {
  /**
   * POST /audiencia/carga — carga masiva por Excel (el front lee el archivo).
   * Body: { filas: [{ codigo, impactos, alcance, frecuencia?, nivel? }], fuente, aplicar }
   * aplicar=false → solo vista previa del cruce.
   */
  async carga(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { filas, fuente, aplicar } = req.body || {};
      if (!Array.isArray(filas) || !filas.length) return err(res, 400, 'El archivo no trae filas');
      if (filas.length > MAX_CARAS) return err(res, 400, `Máximo ${MAX_CARAS} filas por archivo`);
      const f = String(fuente || '').trim();
      if (aplicar && !f) return err(res, 400, 'Indica la fuente de las métricas');
      const data = await cargarAudienciaExcel(filas, f, !!aplicar);
      if (data.aplicado) {
        const { cache } = await import('../utils/cache');
        cache.deletePattern('dashboard');
      }
      res.json({ success: true, data });
    } catch (e) {
      console.error('[audiencia] carga', e);
      err(res, 500, 'No se pudo procesar la carga de métricas');
    }
  },

  /**
   * GET /audiencia/dashboard — audiencia del inventario con TODOS los filtros del
   * dashboard (plaza, formato, tipo, periodo y estatus), igual que Inventario
   * Detallado: mismos parámetros y mismo conjunto de piezas.
   */
  async dashboard(req: AuthRequest, res: Response): Promise<void> {
    try {
      // Paginación y coordenadas no cambian el conjunto: fuera de la llave del caché.
      const params = { ...parseInventoryDetailParams(req), pageNum: 1, limitNum: 0, skip: 0, wantCoords: false, inventarioId: null };
      const data = await cache.getOrSet(
        `dashboard:audiencia:${JSON.stringify(params)}`,
        async () => audienciaDashboard(await dashboardController.inventarioIdsFiltrados(params)),
        CACHE_TTL.INVENTORY_DETAIL,
      );
      res.json({ success: true, data });
    } catch (e) {
      console.error('[audiencia] dashboard', e);
      err(res, 500, 'No se pudieron calcular las métricas del inventario');
    }
  },

  /**
   * POST /audiencia/calcular — servicio único.
   * Body: { caras: [{ inventario_id, inicio, fin, spots?, hora_inicio?, hora_fin?, circuito_id?, circuito? }] }
   *    o: { tipo: 'solicitud'|'propuesta'|'campania', id }
   */
  async calcular(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { tipo, id, caras } = req.body || {};
      if (tipo != null) {
        if (!TIPOS.includes(tipo) || !Number.isInteger(Number(id))) return err(res, 400, 'tipo o id inválido');
        res.json({ success: true, data: await calcularAudienciaRegistro(tipo, Number(id)) });
        return;
      }
      const entradas = leerCaras(caras);
      if (!entradas) return err(res, 400, `caras debe ser una lista de hasta ${MAX_CARAS}`);
      res.json({ success: true, data: await calcularAudiencia(entradas) });
    } catch (e) {
      console.error('[audiencia.calcular]', e);
      err(res, 500, 'No se pudieron calcular las métricas de audiencia');
    }
  },

  async getConfig(_req: AuthRequest, res: Response): Promise<void> {
    try { res.json({ success: true, data: await getConfigAudiencia() }); } catch (e) { console.error(e); err(res, 500, 'Error al leer la configuración'); }
  },

  async putConfig(req: AuthRequest, res: Response): Promise<void> {
    try {
      const b = req.body || {};
      const actual = await getConfigAudiencia();
      const nuevo = {
        periodo_base: PERIODOS.includes(b.periodo_base) ? b.periodo_base : actual.periodo_base,
        tratamiento_ubicacion: TRATAMIENTOS.includes(b.tratamiento_ubicacion) ? b.tratamiento_ubicacion : actual.tratamiento_ubicacion,
        horas_operacion_digital: Number(b.horas_operacion_digital) > 0 && Number(b.horas_operacion_digital) <= 24 ? Number(b.horas_operacion_digital) : actual.horas_operacion_digital,
        spots_por_pantalla: Number.isInteger(Number(b.spots_por_pantalla)) && Number(b.spots_por_pantalla) > 0 ? Number(b.spots_por_pantalla) : actual.spots_por_pantalla,
        mostrar_en_compartir: typeof b.mostrar_en_compartir === 'boolean' ? b.mostrar_en_compartir : actual.mostrar_en_compartir,
      };
      const n = await prisma.$executeRawUnsafe(
        'UPDATE audiencia_config SET periodo_base=?, tratamiento_ubicacion=?, horas_operacion_digital=?, spots_por_pantalla=?, mostrar_en_compartir=?, updated_at=NOW() ORDER BY id LIMIT 1',
        nuevo.periodo_base, nuevo.tratamiento_ubicacion, nuevo.horas_operacion_digital, nuevo.spots_por_pantalla, nuevo.mostrar_en_compartir ? 1 : 0,
      );
      if (!n) {
        await prisma.$executeRawUnsafe(
          'INSERT INTO audiencia_config (periodo_base, tratamiento_ubicacion, horas_operacion_digital, spots_por_pantalla, mostrar_en_compartir, updated_at) VALUES (?,?,?,?,?,NOW())',
          nuevo.periodo_base, nuevo.tratamiento_ubicacion, nuevo.horas_operacion_digital, nuevo.spots_por_pantalla, nuevo.mostrar_en_compartir ? 1 : 0,
        );
      }
      res.json({ success: true, data: nuevo });
    } catch (e) { console.error(e); err(res, 500, 'Error al guardar la configuración'); }
  },

  /** Interruptor "Mostrar métricas de audiencia" de una propuesta (vista compartir y disponibilidad). */
  async getVisibilidad(req: AuthRequest, res: Response): Promise<void> {
    try { res.json({ success: true, data: { mostrar: await mostrarAudienciaPropuesta(Number(req.params.id)) } }); }
    catch (e) { console.error(e); err(res, 500, 'Error al leer la visibilidad'); }
  },

  async putVisibilidad(req: AuthRequest, res: Response): Promise<void> {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || typeof req.body?.mostrar !== 'boolean') return err(res, 400, 'mostrar debe ser true o false');
      await setMostrarAudienciaPropuesta(id, req.body.mostrar, req.user?.userId ?? null);
      res.json({ success: true, data: { mostrar: req.body.mostrar } });
    } catch (e) { console.error(e); err(res, 500, 'Error al guardar la visibilidad'); }
  },

  /**
   * POST /public/disponibilidad/:token/audiencia — la selección en vivo del
   * cliente. Body: { seleccion: [{ circuito_id, inventario_ids: number[] }] }.
   * Los periodos salen del circuito (no del cliente).
   */
  async publicDisponibilidad(req: Request, res: Response): Promise<void> {
    try {
      const config = await getConfigPorToken(req.params.token);
      if (!config?.activo) return err(res, 404, 'Este enlace ya no está disponible.');
      if (!(await mostrarAudienciaPropuesta(config.propuesta_id))) return err(res, 403, 'Métricas no disponibles');
      const sel = Array.isArray(req.body?.seleccion) ? req.body.seleccion : [];
      const caras = await prisma.solicitudCaras.findMany({
        where: { idquote: String(config.propuesta_id) },
        select: { id: true, formato: true, articulo: true, estados: true, inicio_periodo: true, fin_periodo: true, hora_inicio: true, hora_fin: true },
      });
      const porId = new Map(caras.map((c) => [c.id, c]));
      const entradas: EntradaCara[] = [];
      for (const s of sel) {
        const c = porId.get(Number(s?.circuito_id));
        if (!c || !Array.isArray(s.inventario_ids)) continue;
        for (const inv of s.inventario_ids.slice(0, MAX_CARAS)) {
          entradas.push({
            inventario_id: Number(inv), inicio: c.inicio_periodo, fin: c.fin_periodo,
            hora_inicio: c.hora_inicio, hora_fin: c.hora_fin, circuito_id: c.id,
            circuito: [c.articulo, c.formato, c.estados].filter(Boolean).join(' · '),
          });
        }
      }
      res.json({ success: true, data: await calcularAudiencia(entradas.slice(0, MAX_CARAS)) });
    } catch (e) {
      console.error('[audiencia.publicDisponibilidad]', e);
      err(res, 500, 'No se pudieron calcular las métricas');
    }
  },
};
