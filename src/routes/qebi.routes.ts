/**
 * QEBI del demo: reportes de Embudo, Variaciones e impacto y Objetivos con los
 * datos vivos de la BD del demo (ver services/qebi.service.ts). Todo es lectura.
 */
import { Router, Request, Response } from 'express';
import { authMiddleware } from '../middleware/auth.middleware';
import * as qebi from '../services/qebi.service';

const router = Router();
router.use(authMiddleware);

const lista = (v: unknown): string[] =>
  (Array.isArray(v) ? v : v == null ? [] : String(v).split(','))
    .map((x) => String(x).trim()).filter(Boolean);
const numeros = (v: unknown): number[] => lista(v).map(Number).filter((x) => Number.isFinite(x));
const texto = (v: unknown): string | null => (v == null || String(v).trim() === '' ? null : String(v).trim());
const entero = (v: unknown): number | null => { const x = Number(v); return Number.isFinite(x) && x > 0 ? Math.trunc(x) : null; };

function filtros(req: Request): qebi.FiltrosReporte {
  const q = req.query;
  return {
    anio: entero(q.anio) ?? new Date().getFullYear(),
    mes: entero(q.mes),
    plaza: texto(q.plaza), formato: texto(q.formato), mueble: texto(q.mueble),
    cliente: texto(q.cliente), asesor: texto(q.asesor),
    meses: numeros(q.meses), catorcenas: numeros(q.catorcenas), semanas: numeros(q.semanas),
    bases: lista(q.bases), tipos: lista(q.tipos), muebles: lista(q.muebles), digital: lista(q.digital),
    plazas: lista(q.plazas), clientes: lista(q.clientes), asesores: lista(q.asesores),
  };
}

const h = (fn: (req: Request) => Promise<unknown> | unknown) => async (req: Request, res: Response) => {
  try {
    res.json({ success: true, data: await fn(req) });
  } catch (err) {
    console.error('[qebi]', req.path, err);
    res.status(500).json({ success: false, error: 'No se pudo calcular el reporte' });
  }
};

router.get('/anios', h(() => qebi.getAnios()));
router.get('/version', h(() => qebi.getVersion()));
router.get('/opciones', h((req) => qebi.getOpciones(entero(req.query.anio) ?? new Date().getFullYear())));
router.get('/embudo', h((req) => qebi.getEmbudo(filtros(req))));
router.get('/ciclo', h((req) => qebi.getCiclo(filtros(req))));
router.get('/ciclo-tendencia', h((req) => qebi.getCicloTendencia(filtros(req))));
router.get('/propuestas-autorizacion', h((req) => qebi.getPropuestasAutorizacion(filtros(req))));
router.get('/campanias', h((req) => qebi.getCampanias(entero(req.query.limit) ?? 120, filtros(req))));
router.get('/distribucion/:dim', async (req, res) => {
  const dim = String(req.params.dim);
  if (!qebi.dimensionValida(dim)) { res.status(400).json({ success: false, error: 'Dimensión no válida' }); return; }
  return h(() => qebi.getDistribucion(dim, filtros(req)))(req, res);
});
router.get('/ventas-periodo/:periodo', async (req, res) => {
  const p = String(req.params.periodo);
  if (p !== 'mes' && p !== 'catorcena' && p !== 'semana') { res.status(400).json({ success: false, error: 'Periodo no válido' }); return; }
  return h(() => qebi.getVentasPeriodo(p, filtros(req)))(req, res);
});
router.get('/catorcenas', h((req) => qebi.getCatorcenas(entero(req.query.anio) ?? new Date().getFullYear())));
router.get('/venta-total', h((req) => qebi.getVentaTotal(filtros(req))));
router.get('/tarifas', h((req) => qebi.getTarifas(filtros(req))));

router.get('/resumen-ventas', h((req) => qebi.getResumenVentas({
  anio: entero(req.query.anio) ?? new Date().getFullYear(), mes: entero(req.query.mes),
  asesor: texto(req.query.asesor), cliente: texto(req.query.cliente),
})));
router.get('/asesores', h(() => qebi.getAsesores()));
router.get('/clientes', h(() => qebi.getClientes()));

router.get('/historial/eventos', h((req) => qebi.getEventos({
  categoria: texto(req.query.categoria) as qebi.FiltrosHistorial['categoria'],
  campaniaId: entero(req.query.campaniaId), usuario: texto(req.query.usuario),
  soloImpacto: req.query.soloImpacto === 'true', desde: texto(req.query.desde), hasta: texto(req.query.hasta),
  limit: entero(req.query.limit) ?? 100,
})));
router.get('/historial/resumen', h((req) => qebi.getResumen({ desde: texto(req.query.desde), hasta: texto(req.query.hasta) })));
router.get('/historial/contexto/:refId', h((req) => qebi.getContexto(entero(req.params.refId) ?? 0)));
router.get('/impacto', h((req) => qebi.getImpacto({ anio: entero(req.query.anio), desde: texto(req.query.desde), hasta: texto(req.query.hasta) })));

// Objetivos: el demo no tiene tabla de objetivos. Se responden vacíos y los
// cambios no se guardan (viven solo en la sesión del navegador).
router.get('/objetivos', h((req) => ({ anio: entero(req.query.anio) ?? new Date().getFullYear(), mensual: {}, asesores: {} })));

export default router;
