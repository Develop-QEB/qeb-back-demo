import { Request, Response } from 'express';
import { catalogoArticulos, rangoTarifas } from '../services/tarifa-inventario.service';

/** GET /inventarios/articulos-tarifa — formatos con una sola tarifa (se venden como artículo). */
export async function getArticulosTarifa(_req: Request, res: Response): Promise<void> {
  try {
    res.json({ success: true, data: await catalogoArticulos() });
  } catch (error) {
    res.status(500).json({ success: false, error: error instanceof Error ? error.message : 'Error al obtener artículos' });
  }
}

/** GET /inventarios/rango-tarifas?plaza=&formato=&tipo= — tarifa mínima y máxima del inventario que cumple el filtro. */
export async function getRangoTarifas(req: Request, res: Response): Promise<void> {
  try {
    const q = req.query as Record<string, string | undefined>;
    res.json({ success: true, data: await rangoTarifas({ plaza: q.plaza, formato: q.formato, tipo: q.tipo }) });
  } catch (error) {
    res.status(500).json({ success: false, error: error instanceof Error ? error.message : 'Error al obtener tarifas' });
  }
}
