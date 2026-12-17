import { Router } from 'express';
import { audienciaController as c } from '../controllers/audiencia.controller';
import { authMiddleware } from '../middleware/auth.middleware';

// Métricas de audiencia: servicio único de cálculo + configuración.
// La versión pública viaja en /public (vista compartir y disponibilidad).
const router = Router();

router.use(authMiddleware);

router.post('/calcular', c.calcular);
router.get('/dashboard', c.dashboard);
router.post('/carga', c.carga);
router.get('/config', c.getConfig);
router.put('/config', c.putConfig);
router.get('/propuesta/:id/visibilidad', c.getVisibilidad);
router.put('/propuesta/:id/visibilidad', c.putVisibilidad);

export default router;
