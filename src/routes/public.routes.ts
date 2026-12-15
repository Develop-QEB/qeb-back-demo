import { Router } from 'express';
import { propuestasController } from '../controllers/propuestas.controller';
import { campanasController } from '../controllers/campanas.controller';
import { disponibilidadController as disp } from '../controllers/disponibilidad.controller';
import { audienciaController } from '../controllers/audiencia.controller';

const router = Router();

// Public routes (no auth required)
router.get('/propuestas/:id', propuestasController.getPublicDetails.bind(propuestasController));
// KML publico para abrir lo seleccionado en Google Maps (?ids=1,2,3)
router.get('/propuestas/:id/kml', propuestasController.getPublicKML.bind(propuestasController));

// Vista del cliente con switch de disponibilidad (acceso por token, no por id)
router.get('/disponibilidad/:token', disp.publicView);
router.put('/disponibilidad/:token/seleccion', disp.publicSeleccion);
router.put('/disponibilidad/:token/cantidad', disp.publicCantidad);
router.post('/disponibilidad/:token/chat', disp.publicChat);
router.post('/disponibilidad/:token/enviar', disp.publicEnviar);
// Métricas de audiencia de la selección en vivo del cliente (servicio único)
router.post('/disponibilidad/:token/audiencia', audienciaController.publicDisponibilidad);

// TEMPORAL: Limpiar artes de prueba (quitar después de desarrollo)
router.delete('/campanas/:id/limpiar-artes-prueba', campanasController.limpiarArtesPrueba.bind(campanasController));

export default router;
