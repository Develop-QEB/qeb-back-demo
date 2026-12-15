import { Router } from 'express';
import { campanasController } from '../controllers/campanas.controller';
import { authMiddleware } from '../middleware/auth.middleware';
import { sincronizarTarifaInventario } from '../middleware/tarifa-inventario.middleware';

const router = Router();

router.use(authMiddleware);
// Demo: circuitos con tarifa por inventario recalculan su costo tras cada cambio.
router.use('/:id', sincronizarTarifaInventario('campania'));

// Rutas estáticas (ANTES de /:id para que no las capture el parámetro dinámico)
router.get('/stats', campanasController.getStats.bind(campanasController));
// POST: misma respuesta, pero acepta `ids` en el body (universo explícito de
// campañas cuando el front filtra en cliente; evita URLs enormes).
router.post('/stats', campanasController.getStats.bind(campanasController));
router.get('/usuarios/lista', campanasController.getUsuarios.bind(campanasController));
router.get('/usuarios/operaciones', campanasController.getUsuariosOperaciones.bind(campanasController));
router.get('/ordenes-montaje/cat', campanasController.getOrdenMontajeCAT.bind(campanasController));
router.get('/ordenes-montaje/invian', campanasController.getOrdenMontajeINVIAN.bind(campanasController));

// Batch endpoints
router.post('/batch-inversiones', campanasController.getBatchInversiones.bind(campanasController));
router.post('/batch-inversiones-costo', campanasController.getBatchInversionesCostoPorCatorcena.bind(campanasController));
router.get('/batch-inventarios', campanasController.getBatchInventarios.bind(campanasController));
router.get('/export-layout', campanasController.getExportLayout.bind(campanasController));

// Rutas dinámicas con :id
router.get('/', campanasController.getAll.bind(campanasController));
// Bulk de inventario para el Versionario (antes de '/:id' para que no colisione)
router.get('/inventario-versionario-bulk', campanasController.getInventarioVersionarioBulk.bind(campanasController));
router.get('/:id', campanasController.getById.bind(campanasController));
router.patch('/:id', campanasController.update.bind(campanasController));
router.patch('/:id/status', campanasController.updateStatus.bind(campanasController));

// Inventario
router.get('/:id/inventario', campanasController.getInventarioReservado.bind(campanasController));
router.get('/:id/inventario-aps', campanasController.getInventarioConAPS.bind(campanasController));
router.get('/:id/inventario-arte', campanasController.getInventarioConArte.bind(campanasController));
router.get('/:id/inventario-sin-arte', campanasController.getInventarioSinArte.bind(campanasController));
router.get('/:id/inventario-testigos', campanasController.getInventarioTestigos.bind(campanasController));

// Caras e historial
router.get('/:id/caras', campanasController.getCaras.bind(campanasController));
router.patch('/:id/caras/bulk', campanasController.bulkUpdateCaras.bind(campanasController));
router.patch('/:id/caras/:caraId', campanasController.updateCara.bind(campanasController));
router.post('/:id/caras', campanasController.createCara.bind(campanasController));
router.delete('/:id/caras/:caraId', campanasController.deleteCara.bind(campanasController));
router.get('/:id/historial', campanasController.getHistorial.bind(campanasController));

// Reservas (para modal de asignación)
router.get('/:id/reservas-modal', campanasController.getReservasForModal.bind(campanasController));
router.get('/:id/reservas-historial', campanasController.getReservasHistorial.bind(campanasController));
router.post('/:id/reservas', campanasController.createReservas.bind(campanasController));
router.delete('/:id/reservas', campanasController.deleteReservas.bind(campanasController));

// Comentarios
router.post('/:id/comentarios', campanasController.addComment.bind(campanasController));

// SAP
router.post('/:id/mark-posted-sap', campanasController.markPostedToSAP.bind(campanasController));
router.post('/:id/mark-posted-aps', campanasController.markPostedAPS.bind(campanasController));
router.post('/:id/unmark-posted-aps', campanasController.unmarkPostedAPS.bind(campanasController));

// Bitácora de POSTs a SAP: guarda/consulta a QUIÉN se mandó cada APS (snapshot
// del cliente al momento del envío) — sobrevive a cambios de cliente en la campaña.
router.post('/:id/post-log', campanasController.registrarPostLog.bind(campanasController));
router.get('/:id/post-log', campanasController.getPostLog.bind(campanasController));

// APS
router.post('/:id/assign-aps', campanasController.assignAPS.bind(campanasController));
router.post('/:id/remove-aps', campanasController.removeAPS.bind(campanasController));

// APS Pre Factura — sibling de assign-aps: además de generar el APS lo
// etiqueta como "Pre Factura" (bloquea POST a SAP). cancel-prefactura
// quita la etiqueta y regresa las reservas a Sin APS.
router.post('/:id/assign-aps-prefactura', (req, res) => {
  req.body.prefactura = true;
  return campanasController.assignAPS(req as any, res);
});
router.post('/:id/cancel-prefactura', campanasController.cancelPrefactura.bind(campanasController));

// Gestión de Artes
router.get('/:id/artes-existentes', campanasController.getArtesExistentes.bind(campanasController));
router.post('/:id/biblioteca-artes', campanasController.addToBibliotecaArtes.bind(campanasController));
router.post('/:id/verificar-arte', campanasController.verificarArteExistente.bind(campanasController));
router.post('/:id/assign-arte', campanasController.assignArte.bind(campanasController));
router.post('/:id/assign-arte-digital', campanasController.assignArteDigital.bind(campanasController));
router.post('/:id/add-arte-digital', campanasController.addArteDigital.bind(campanasController));
router.get('/:id/imagenes-digitales-bulk', campanasController.getImagenesDigitalesBulk.bind(campanasController));
router.get('/:id/imagenes-digitales/:reservaId', campanasController.getImagenesDigitales.bind(campanasController));
router.get('/:id/reserva-archivo/:reservaId', campanasController.getReservaArchivo.bind(campanasController));
router.get('/:id/digital-file-summaries', campanasController.getDigitalFileSummaries.bind(campanasController));
router.delete('/:id/imagenes-digitales', campanasController.deleteImagenesDigitales.bind(campanasController));
router.post('/:id/assign-arte-tradicional', campanasController.assignArteTradicional.bind(campanasController));
router.get('/:id/artes-tradicionales/:reservaId', campanasController.getArtesTradicionales.bind(campanasController));
router.get('/:id/tradicional-file-summaries', campanasController.getTradicionalFileSummaries.bind(campanasController));
router.post('/:id/arte-status', campanasController.updateArteStatus.bind(campanasController));
router.post('/:id/completar-correccion', campanasController.completarCorreccionEnviarRevision.bind(campanasController));
router.patch('/:id/artes/estatus-operaciones', campanasController.updateArteEstatusOperaciones.bind(campanasController));
router.post('/:id/instalado', campanasController.updateInstalado.bind(campanasController));
router.post('/:id/check-reservas-tareas', campanasController.checkReservasTareas.bind(campanasController));
router.delete('/:id/limpiar-artes-prueba', campanasController.limpiarArtesPrueba.bind(campanasController));

// Comentarios de Revisión de Artes (por tarea)
router.get('/:id/tareas/:tareaId/comentarios-arte', campanasController.getComentariosRevisionArte.bind(campanasController));
router.post('/:id/tareas/:tareaId/comentarios-arte', campanasController.addComentarioRevisionArte.bind(campanasController));
router.delete('/:id/comentarios-arte/:comentarioId', campanasController.deleteComentarioRevisionArte.bind(campanasController));

// Tareas
router.get('/:id/tareas', campanasController.getTareas.bind(campanasController));
router.post('/:id/tareas', campanasController.createTarea.bind(campanasController));
router.patch('/:id/tareas/:tareaId', campanasController.updateTarea.bind(campanasController));
router.post('/:id/tareas/:tareaId/enviar-orden-programacion', campanasController.enviarOrdenProgramacion.bind(campanasController));
router.post('/:id/tareas/:tareaId/activar-orden-instalacion', campanasController.activarOrdenInstalacion.bind(campanasController));
router.delete('/:id/tareas/:tareaId', campanasController.deleteTarea.bind(campanasController));

export default router;
