import { Router } from 'express';
import { chatbotController } from '../controllers/chatbot.controller';
import { authMiddleware } from '../middleware/auth.middleware';

const router = Router();

router.use(authMiddleware);

router.post('/', chatbotController.chat.bind(chatbotController));
router.get('/logs', chatbotController.getLogs.bind(chatbotController));
// Retomar conversaciones: las del usuario en sesión.
router.get('/conversaciones', chatbotController.misConversaciones.bind(chatbotController));
router.get('/conversaciones/:id', chatbotController.conversacion.bind(chatbotController));

export default router;
