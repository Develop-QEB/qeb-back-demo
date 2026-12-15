import { Router } from 'express';
import { propuestasController } from '../controllers/propuestas.controller';
import { authMiddleware } from '../middleware/auth.middleware';
import { sincronizarTarifaInventario } from '../middleware/tarifa-inventario.middleware';
import { uploadGeneral } from '../middleware/upload.middleware';
import { disponibilidadController as disp } from '../controllers/disponibilidad.controller';

const router = Router();

router.use(authMiddleware);
// Demo: circuitos con tarifa por inventario recalculan su costo tras cada cambio.
router.use('/:id', sincronizarTarifaInventario('propuesta'));

// Switch de disponibilidad (el cliente elige sobre la vista de compartir)
router.get('/disponibilidad/activas', disp.activas);
router.get('/:id/disponibilidad', disp.getPanel);
router.put('/:id/disponibilidad', disp.updateConfig);
router.post('/:id/disponibilidad/enviar', disp.enviar);
router.get('/:id/disponibilidad/alternativas/:caraId', disp.alternativas);
router.post('/:id/disponibilidad/sustituir', disp.sustituir);
router.post('/:id/disponibilidad/reabrir', disp.reabrir);
router.get('/:id/chat', disp.getChat);
router.post('/:id/chat', disp.postChatAsesor);

// GET routes - specific routes before generic /:id
router.get('/', propuestasController.getAll.bind(propuestasController));
router.get('/stats', propuestasController.getStats.bind(propuestasController));
router.get('/versionario', propuestasController.getVersionarioData.bind(propuestasController));
router.get('/:id/full', propuestasController.getFullDetails.bind(propuestasController));
router.get('/:id/inventario', propuestasController.getInventarioReservado.bind(propuestasController));
router.get('/:id/comments', propuestasController.getComments.bind(propuestasController));
router.get('/:id/reservas-modal', propuestasController.getReservasForModal.bind(propuestasController));
router.get('/:id/reservas-historial', propuestasController.getReservasHistorial.bind(propuestasController));
router.get('/:id/caras', propuestasController.getCaras.bind(propuestasController));
router.get('/:id/historial', propuestasController.getHistorial.bind(propuestasController));
router.get('/:id/completitud', propuestasController.getCompletitud.bind(propuestasController));
router.get('/:id', propuestasController.getById.bind(propuestasController));

// POST routes
router.post('/:id/comments', propuestasController.addComment.bind(propuestasController));
router.post('/:id/approve', propuestasController.approve.bind(propuestasController));
router.post('/:id/reservas', propuestasController.createReservas.bind(propuestasController));
router.post('/:id/reservas/toggle', propuestasController.toggleReserva.bind(propuestasController));
// Bloquear / desbloquear un circuito (apartado exclusivo de Tráfico). body: { activo: boolean }
router.post('/:id/circuito/:caraId/bloqueo', propuestasController.toggleBloqueoCircuito.bind(propuestasController));

// PATCH routes
router.patch('/:id/status', propuestasController.updateStatus.bind(propuestasController));
router.patch('/:id/asignados', propuestasController.updateAsignados.bind(propuestasController));
router.patch('/:id/caras/bulk', propuestasController.bulkUpdateCaras.bind(propuestasController));
router.patch('/:id/caras/:caraId', (req, res, next) => {
  console.log('[DEBUG] PATCH /:id/caras/:caraId hit - params:', req.params);
  next();
}, propuestasController.updateCara.bind(propuestasController));
router.patch('/:id', propuestasController.updatePropuesta.bind(propuestasController));
router.post('/:id/archivo', uploadGeneral.single('archivo'), propuestasController.uploadArchivo.bind(propuestasController));
router.post('/:id/caras', propuestasController.createCara.bind(propuestasController));

// DELETE routes
router.delete('/:id/caras/:caraId', propuestasController.deleteCara.bind(propuestasController));
router.delete('/:id/reservas', propuestasController.deleteReservas.bind(propuestasController));

export default router;
