import { Request, Response } from 'express';
import { catalogoArticulos, rangoTarifas } from '../services/tarifa-inventario.service';
import { disponiblesParaCircuito } from '../services/seleccion-circuito.service';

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

/**
 * POST /solicitudes/disponibilidad-lista — caras libres de un circuito sin guardar
 * (body: los mismos campos que disponibilidad-preview). Sirve para autoseleccionar
 * y para pintar el mapa al crear una propuesta.
 */
export async function postDisponibilidadLista(req: Request, res: Response): Promise<void> {
  try {
    const piezas = await disponiblesParaCircuito((req.body?.cara || {}) as Record<string, unknown>);
    res.json({
      success: true,
      data: (piezas || []).map((p) => ({
        id: p.id, codigo_unico: p.codigo_unico, ubicacion: p.ubicacion, mueble: p.mueble,
        municipio: p.municipio, plaza: p.plaza, tradicional_digital: p.tradicional_digital,
        latitud: p.latitud, longitud: p.longitud, tarifa_publica: p.tarifa_publica,
        cto: p.cto, imagen_url: p.imagen_url, aud_impactos: p.aud_impactos,
      })),
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error instanceof Error ? error.message : 'Error al calcular disponibilidad' });
  }
}
