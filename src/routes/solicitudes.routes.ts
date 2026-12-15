import { Router } from 'express';
import { solicitudesController } from '../controllers/solicitudes.controller';
import { authMiddleware } from '../middleware/auth.middleware';
import { sincronizarTarifaInventario } from '../middleware/tarifa-inventario.middleware';
import { postDisponibilidadLista } from '../controllers/tarifa-inventario.controller';
import { uploadGeneral } from '../middleware/upload.middleware';
import { disponibilidadController } from '../controllers/disponibilidad.controller';

const router = Router();

router.use(authMiddleware);
// Demo: circuitos con tarifa por inventario recalculan su costo tras cada cambio.
router.use('/:id', sincronizarTarifaInventario('solicitud'));

// Disponibles por circuito mientras se captura la cotización (switch de disponibilidad)
router.post('/disponibilidad-preview', disponibilidadController.preview);
router.post('/disponibilidad-lista', postDisponibilidadLista);

// Evaluar autorización - requiere autenticación para identificar al usuario
router.post('/evaluar-autorizacion', solicitudesController.evaluarAutorizacion.bind(solicitudesController));

// Filtro DG (Gerente Comercial VP/Plazas): decisión sobre la tarea de filtro
// antes de que la autorización llegue al Director General.
router.post('/filtro-dg/:tareaId/aprobar', solicitudesController.aprobarFiltroDg.bind(solicitudesController));
router.post('/filtro-dg/:tareaId/rechazar', solicitudesController.rechazarFiltroDg.bind(solicitudesController));

router.get('/', solicitudesController.getAll.bind(solicitudesController));
router.get('/stats', solicitudesController.getStats.bind(solicitudesController));
router.get('/catorcenas', solicitudesController.getCatorcenas.bind(solicitudesController));
router.get('/export', solicitudesController.exportAll.bind(solicitudesController));
router.get('/users', solicitudesController.getUsers.bind(solicitudesController));
router.get('/inventario-filters', solicitudesController.getInventarioFilters.bind(solicitudesController));
router.get('/formatos-by-ciudades', solicitudesController.getFormatosByCiudades.bind(solicitudesController));
router.get('/inventario-options', solicitudesController.getInventarioOptions.bind(solicitudesController));
router.get('/next-id', solicitudesController.getNextId.bind(solicitudesController));
router.post('/', solicitudesController.create.bind(solicitudesController));
router.get('/:id', solicitudesController.getById.bind(solicitudesController));
router.put('/:id', solicitudesController.update.bind(solicitudesController));
router.patch('/:id/status', solicitudesController.updateStatus.bind(solicitudesController));
router.post('/:id/atender', solicitudesController.atender.bind(solicitudesController));
router.get('/:id/comments', solicitudesController.getComments.bind(solicitudesController));
router.post('/:id/comments', solicitudesController.addComment.bind(solicitudesController));
router.get('/:id/notas-direccion', solicitudesController.getNotasDireccion.bind(solicitudesController));
router.post('/:id/notas-direccion', solicitudesController.addNotaDireccion.bind(solicitudesController));
router.post('/:id/archivo', uploadGeneral.single('archivo'), solicitudesController.uploadArchivo.bind(solicitudesController));
router.delete('/:id', solicitudesController.delete.bind(solicitudesController));

export default router;
