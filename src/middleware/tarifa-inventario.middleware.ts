import { NextFunction, Request, Response } from 'express';
import {
  propuestaDeCampania,
  propuestaDeSolicitud,
  sincronizarCostoPorInventario,
} from '../services/tarifa-inventario.service';

type Origen = 'propuesta' | 'campania' | 'solicitud';

/**
 * Tras cualquier cambio exitoso (POST/PUT/PATCH/DELETE) sobre /:id de
 * propuestas, campañas o cotizaciones, recalcula el costo de los circuitos en
 * modo "inventario" (suma de la tarifa de las caras reservadas). Corre después
 * de responder, así no retrasa ni rompe la petición original.
 */
export function sincronizarTarifaInventario(origen: Origen) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'GET') return next();
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) return next();
    res.on('finish', () => {
      if (res.statusCode >= 400) return;
      void (async () => {
        try {
          const propuestaId =
            origen === 'propuesta' ? id
            : origen === 'campania' ? await propuestaDeCampania(id)
            : await propuestaDeSolicitud(id);
          if (propuestaId) await sincronizarCostoPorInventario(propuestaId);
        } catch (e) {
          console.error('[tarifa-inventario] no se pudo recalcular el costo:', e instanceof Error ? e.message : e);
        }
      })();
    });
    next();
  };
}
