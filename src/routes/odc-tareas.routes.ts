import { Router, Response } from 'express';
import { authMiddleware } from '../middleware/auth.middleware';
import { AuthRequest } from '../types';
import { getAsignablesOdc, getDetalleOdcPorTarea, OdcError } from '../services/odc-tareas.service';

// Tareas de facturación por ODC. El alta va en POST /campanas/:id/assign-aps y
// finalizar/reabrir en los endpoints normales de /notificaciones.
const router = Router();
router.use(authMiddleware);

function responderError(res: Response, error: unknown) {
  if (!(error instanceof OdcError)) console.error('[odc-tareas]', error);
  res.status(error instanceof OdcError ? error.status : 500).json({
    success: false,
    error: error instanceof OdcError ? error.message : 'Error al consultar la ODC',
  });
}

router.get('/asignables', async (_req: AuthRequest, res: Response) => {
  try {
    res.json({ success: true, data: await getAsignablesOdc() });
  } catch (e) { responderError(res, e); }
});

router.get('/tarea/:tareaId', async (req: AuthRequest, res: Response) => {
  try {
    const tareaId = parseInt(String(req.params.tareaId), 10);
    if (isNaN(tareaId)) throw new OdcError(400, 'Tarea inválida');
    const actor = { id: req.user?.userId || 0, nombre: req.user?.nombre || 'Usuario', rol: req.user?.rol };
    res.json({ success: true, data: await getDetalleOdcPorTarea(tareaId, actor) });
  } catch (e) { responderError(res, e); }
});

export default router;
